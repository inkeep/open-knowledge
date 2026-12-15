import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SERVER_CRASH_LOG } from '@inkeep/openknowledge-core';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { getLocalDir } from './config/paths.ts';
import { logsCurrentPath } from './telemetry-file-sink.ts';

export interface CrashRecord {
  timestamp: string;
  origin: string;
  error: { name: string; message: string; stack: string | null };
  pid: number;
  uptimeSec: number;
}

export function buildCrashRecord(err: unknown, origin: string): CrashRecord {
  const error =
    err instanceof Error
      ? { name: err.name, message: err.message, stack: err.stack ?? null }
      : { name: 'NonError', message: String(err), stack: null };
  return {
    timestamp: new Date().toISOString(),
    origin,
    error,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime() * 1000) / 1000,
  };
}

export function writeCrashArtifacts(
  brainDir: string,
  record: CrashRecord,
  home?: string,
  localDir: string = getLocalDir(brainDir),
): void {
  try {
    mkdirSync(localDir, { recursive: true, mode: cloudStateDirectoryMode(localDir) });
    atomicWriteFileSync(join(localDir, SERVER_CRASH_LOG), `${JSON.stringify(record, null, 2)}\n`);
  } catch {}
  try {
    const logsPath = logsCurrentPath(brainDir, home);
    mkdirSync(dirname(logsPath), { recursive: true, mode: 0o700 });
    const line = {
      level: 60,
      time: Date.parse(record.timestamp),
      name: 'crash',
      origin: record.origin,
      err: record.error,
      pid: record.pid,
      uptimeSec: record.uptimeSec,
      msg: `fatal ${record.origin} — process crashing`,
    };
    writeFileSync(logsPath, `${JSON.stringify(line)}\n`, { flag: 'a' });
  } catch {}
}

const capturedBrainDirs = new Map<
  string,
  { count: number; home: string | undefined; localDir: string | undefined }
>();
let monitorRegistered = false;

function onMonitor(err: unknown, origin: string): void {
  try {
    const record = buildCrashRecord(err, origin);
    for (const [brainDir, { home, localDir }] of capturedBrainDirs) {
      writeCrashArtifacts(brainDir, record, home, localDir);
    }
  } catch {}
}

export interface CrashCaptureHandle {
  uninstall: () => void;
}

export function installCrashCapture(
  brainDir: string,
  home?: string,
  localDir?: string,
): CrashCaptureHandle {
  capturedBrainDirs.set(brainDir, {
    count: (capturedBrainDirs.get(brainDir)?.count ?? 0) + 1,
    home,
    localDir,
  });
  if (!monitorRegistered) {
    monitorRegistered = true;
    process.on('uncaughtExceptionMonitor', onMonitor);
  }
  let uninstalled = false;
  return {
    uninstall: () => {
      if (uninstalled) return;
      uninstalled = true;
      const captured = capturedBrainDirs.get(brainDir);
      if (captured === undefined || captured.count <= 1) capturedBrainDirs.delete(brainDir);
      else capturedBrainDirs.set(brainDir, { ...captured, count: captured.count - 1 });
    },
  };
}
