import { fileURLToPath } from 'node:url';
import { RUNTIME_VERSION } from '@inkeep/openknowledge-server';
import { MissingNativeBindingError } from '../../native/load-native-config.ts';

export interface ReadinessReport {
  readonly ready: boolean;
  readonly contract?: string;
  readonly runtime: string;
  readonly reason?: string;
  readonly recovery?: string;
}

export interface ReadinessOptions {
  readonly loadLocalBrain?: () => Promise<
    Pick<
      typeof import('@inkeep/openknowledge-local-brain'),
      'probeLocalRuntime' | 'LOCAL_BRAIN_CONTRACT'
    >
  >;
  readonly electron?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export async function checkMcpReadiness(options: ReadinessOptions = {}): Promise<ReadinessReport> {
  const env = options.env ?? process.env;
  const electron = options.electron ?? process.versions.electron !== undefined;
  try {
    const local = await (
      options.loadLocalBrain ?? (() => import('@inkeep/openknowledge-local-brain'))
    )();
    await local.probeLocalRuntime(
      electron
        ? {
            nativeBindingRoot:
              env.OK_SQLITE_NATIVE_ROOT ??
              fileURLToPath(new URL('./sqlite-native/', import.meta.url)),
          }
        : {},
    );
    return { ready: true, contract: local.LOCAL_BRAIN_CONTRACT, runtime: RUNTIME_VERSION };
  } catch (error) {
    return {
      ready: false,
      runtime: RUNTIME_VERSION,
      reason: error instanceof Error ? error.message : String(error),
      recovery:
        error instanceof MissingNativeBindingError
          ? 'Then restart your agent.'
          : 'Reinstall or update OpenKnowledge, then restart your agent.',
    };
  }
}

export async function runMcpReadinessCheck(
  write: (line: string) => void = (line) => process.stdout.write(line),
  writeError: (line: string) => void = (line) => process.stderr.write(line),
): Promise<number> {
  const { recovery, ...report } = await checkMcpReadiness();
  write(`${JSON.stringify(report)}\n`);
  if (report.ready) return 0;
  writeError(
    `OpenKnowledge ${report.runtime} cannot serve local brains here: ${report.reason?.replace(/\.$/, '')}. ${recovery}\n`,
  );
  return 1;
}
