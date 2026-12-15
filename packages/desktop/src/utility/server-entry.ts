import { rename, writeFile } from 'node:fs/promises';
import { type KeyringSmokeResult, runKeyringSmoke } from './keyring-smoke.ts';

export type { KeyringSmokeResult } from './keyring-smoke.ts';

export interface KeyringSmokeEntryDeps {
  exit: (code: number) => void;
  runSmoke?: () => Promise<KeyringSmokeResult>;
  env?: Record<string, string | undefined>;
  writeSmokeResult?: (path: string, contents: string) => Promise<void>;
}

export async function runKeyringSmokeEntry(deps: KeyringSmokeEntryDeps): Promise<void> {
  const env = deps.env ?? (process.env as Record<string, string | undefined>);
  const result = await (deps.runSmoke ?? runKeyringSmoke)();
  const outPath = env.OK_DEBUG_KEYRING_SMOKE_OUT;
  if (outPath && outPath.length > 0) {
    try {
      await (deps.writeSmokeResult ?? defaultWriteSmokeResult)(
        outPath,
        `${JSON.stringify(result)}\n`,
      );
    } catch (err) {
      console.warn('[utility] auto-smoke write failed', {
        err: (err as Error).message,
        outPath,
      });
    }
  }
  deps.exit(0);
}

async function defaultWriteSmokeResult(path: string, contents: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, contents, { encoding: 'utf-8' });
  await rename(tmp, path);
}

if ((process as NodeJS.Process & { parentPort?: unknown }).parentPort) {
  void runKeyringSmokeEntry({ exit: (code) => process.exit(code) });
}
