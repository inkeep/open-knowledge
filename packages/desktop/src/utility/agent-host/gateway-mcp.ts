import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { currentDesktopProduct, resolveDesktopProductName } from '@inkeep/openknowledge-core';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  confirmLiveGateway,
  desktopGatewayExpectation,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  ossGatewayExpectation,
  readOssServeBuild,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server';
import type { AgentBrain } from '../../shared/agent-host.ts';

export interface GatewayMcp {
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
}

export async function gatewayMcpFor(
  brain: Pick<AgentBrain, 'cli'>,
  paths: BackgroundHostPaths | null = currentDesktopProduct().backgroundHost
    ? backgroundHostPaths(currentDesktopProduct())
    : null,
): Promise<GatewayMcp | null> {
  if (paths === null) return null;
  const { OK_BRAIN: selector, OK_BRAIN_ID: brainId } = brain.cli.pin;
  const live = await confirmLiveGateway(paths, {
    client: 'cli',
    expectation:
      resolveDesktopProductName() === 'oss'
        ? existsSync(join(process.resourcesPath, 'app.asar'))
          ? ossGatewayExpectation(process.resourcesPath, process.env.OK_CLOUD_ORIGIN)
          : desktopGatewayExpectation(
              readOssServeBuild(join(__dirname, '..')),
              process.env.OK_CLOUD_ORIGIN,
            )
        : undefined,
    version: 'agent-host',
    timeoutMs: 1_000,
    lock: { assess: assessLockHolder, holds: verdictHoldsLock },
  });
  if (!live) return null;
  const { discovery, token } = live;
  return {
    url: new URL('/mcp', discovery.url).toString(),
    headers: [
      { name: 'authorization', value: `Bearer ${token}` },
      ...(selector ? [{ name: GATEWAY_BRAIN_HEADER, value: encodeURIComponent(selector) }] : []),
      ...(brainId ? [{ name: GATEWAY_BRAIN_ID_HEADER, value: brainId }] : []),
    ],
  };
}
