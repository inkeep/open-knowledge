import { resolve } from 'node:path';
import { localStateRoot } from '@inkeep/openknowledge-core/server';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import type { ToolError } from '@inkeep/openknowledge-server/brain-forwarding';
import type { FederatedBrains } from '@inkeep/openknowledge-server/brain-mcp';
import { createFederatedLocalBrains } from '../federated-brains.ts';
import type { LocalBrains, LocalBrainsOptions } from '../local-brains.ts';
import type { CloudBrains } from './cloud.ts';

export interface SqliteBrainsOptions {
  readonly startupCwd: string;
  readonly pinned?: string;
  readonly pinnedId?: string;
  readonly brainsRoot?: string;
  readonly cloud?: CloudBrains;
  readonly discover?: () => LocalBrainEntry[];
  readonly startFolder?: LocalBrainsOptions['startFolder'];
  readonly local?: LocalBrains;
}

export function createSqliteBrains(
  options: SqliteBrainsOptions,
): FederatedBrains & { close(): Promise<void>; cloudUnchecked(error: ToolError): boolean } {
  const stateRoot =
    options.brainsRoot === undefined
      ? localStateRoot(process.env, (message) => process.stderr.write(`[mcp] ${message}\n`))
      : resolve(options.brainsRoot, '..');
  return createFederatedLocalBrains({
    scopedCaller: true,
    startupCwd: options.startupCwd,
    ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
    ...(options.pinnedId !== undefined ? { pinnedId: options.pinnedId } : {}),
    stateRoot,
    ...(options.brainsRoot === undefined ? { env: { OK_CHANNEL: process.env.OK_CHANNEL } } : {}),
    ...(options.cloud ? { cloud: options.cloud } : {}),
    ...(options.discover ? { discover: options.discover } : {}),
    ...(options.startFolder ? { startFolder: options.startFolder } : {}),
    ...(options.local ? { local: options.local } : {}),
  });
}
