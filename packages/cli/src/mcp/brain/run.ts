import { OK_HOSTED_AGENT_ENV } from '@inkeep/openknowledge-core';
import type { FederatedServeOptions } from '@inkeep/openknowledge-server/brain-mcp';
import { type AgentEnvironment, resolveAgentIdentity } from '../../brain/identity.ts';

export interface BrainMcpOptions {
  readonly startupCwd: string;
  readonly port?: string;
  readonly project?: string;
  readonly projectId?: string;
}

export function agentServeOptions(env: AgentEnvironment): FederatedServeOptions {
  return {
    identity: resolveAgentIdentity(env, 'mcp'),
    ...(env[OK_HOSTED_AGENT_ENV] === '1' ? { skillsHints: false } : {}),
  };
}

export async function runBrainMcp(opts: BrainMcpOptions): Promise<void> {
  const serve = agentServeOptions(process.env);
  if (opts.port === undefined) {
    const early = (await import('./early-handshake.ts')).takeEarlyStdio();
    try {
      const { runCloudPipe } = await import('./pipe.ts');
      await runCloudPipe({
        startupCwd: opts.startupCwd,
        ...(opts.project !== undefined ? { pinned: opts.project } : {}),
        ...(opts.projectId !== undefined ? { pinnedId: opts.projectId } : {}),
        serve,
        ...(early !== undefined ? { start: early.start } : {}),
      });
    } catch (error) {
      early?.fail(error);
      throw error;
    }
    return;
  }

  const { runUnifiedMcp } = await import('./unified-run.ts');
  await runUnifiedMcp({
    startupCwd: opts.startupCwd,
    ...(opts.port !== undefined ? { port: opts.port } : {}),
    ...(opts.project !== undefined ? { pinned: opts.project } : {}),
    ...(opts.projectId !== undefined ? { pinnedId: opts.projectId } : {}),
    serve,
  });
}
