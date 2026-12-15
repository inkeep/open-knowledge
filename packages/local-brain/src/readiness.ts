import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';

export const LOCAL_BRAIN_CONTRACT = 'ok-project-mcp/1';

export interface LocalRuntimeProbeOptions {
  readonly nativeBindingRoot?: string;
}

export async function probeLocalRuntime(options: LocalRuntimeProbeOptions = {}): Promise<void> {
  const nativeBinding = options.nativeBindingRoot
    ? resolveCurrentNativeBinding(options.nativeBindingRoot)
    : undefined;
  const db = openNodeSqliteDb(':memory:', nativeBinding ? { nativeBinding } : {});
  try {
    const { rows } = await db.query<{ ready: number }>('SELECT 1 AS ready');
    if (rows[0]?.ready !== 1) throw new Error('SQLite answered an unexpected probe result');
  } finally {
    db.close();
  }
}
