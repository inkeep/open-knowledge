import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { ACP_LAUNCH_FAILURE_LOG, spawnErrorLogOpenMode } from '@inkeep/openknowledge-core';
import type { ThreadFailureDetail } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { tracedAppendNoFollowSync, tracedRmSync } from '../fs-traced.ts';
import { redactDiagnostic } from './diagnostics.ts';

export type AcpLaunchFailureReason = Extract<
  ThreadFailureDetail['reason'],
  'connect' | 'session-setup'
>;

export function isAcpLaunchFailureReason(
  reason: ThreadFailureDetail['reason'],
): reason is AcpLaunchFailureReason {
  return reason === 'connect' || reason === 'session-setup';
}

export interface AcpLaunchFailureEntry {
  at: Date;
  threadId: string;
  agentId: string;
  agentSource: 'registry' | 'custom';
  reason: AcpLaunchFailureReason;
  detail: string | undefined;
  machineDetail: string | undefined;
}

export function acpLaunchFailureLogPath(localDir: string): string {
  return join(localDir, ACP_LAUNCH_FAILURE_LOG);
}

function formatAcpLaunchFailureEntry(entry: AcpLaunchFailureEntry): string {
  const lines = [
    `=== acp launch failure ${entry.at.toISOString()} thread=${entry.threadId} agent=${entry.agentId} source=${entry.agentSource} reason=${entry.reason} ===`,
  ];
  if (entry.detail !== undefined && entry.detail !== '') lines.push(entry.detail);
  if (entry.machineDetail !== undefined && entry.machineDetail !== '') {
    lines.push('--- stderr tail ---', entry.machineDetail);
  }
  return redactDiagnostic(`${lines.join('\n')}\n\n`);
}

const pendingWrites = new Map<string, Promise<void>>();

export function recordAcpLaunchFailure(
  localDir: string,
  entry: AcpLaunchFailureEntry,
): Promise<void> {
  const path = acpLaunchFailureLogPath(localDir);
  const text = formatAcpLaunchFailureEntry(entry);
  const previous = pendingWrites.get(path) ?? Promise.resolve();
  const write = previous.then(async () => {
    const current = await lstat(path).catch(() => undefined);
    if (current !== undefined && !current.isFile())
      throw new Error(`not writing to ${path}: it is not a regular file`);
    if (spawnErrorLogOpenMode(current?.size) === 'w') tracedRmSync(path, { force: true });
    tracedAppendNoFollowSync(path, text, 0o666);
  });
  const settled = write.then(
    () => undefined,
    () => undefined,
  );
  pendingWrites.set(path, settled);
  void settled.then(() => {
    if (pendingWrites.get(path) === settled) pendingWrites.delete(path);
  });
  return write;
}
