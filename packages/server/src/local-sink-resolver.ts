import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { brainStateRoot, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core/brain-discovery';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';

export const TELEMETRY_ATTRIBUTE_DENYLIST: readonly string[] = Object.freeze([
  'authorization',
  'auth.token',
  'auth.bearer',
  'cookie',
  'set-cookie',
  'x-api-key',
  'password',
  'secret',
]);

const SPANS_MAX_BYTES = 52_428_800;
const LOGS_MAX_BYTES = 26_214_400;

export interface ResolveLocalSinkArgs {
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  projectDir: string;
  home?: string;
  knownProject?: boolean;
}

export interface ResolvedLocalSink {
  telemetry: {
    projectDir: string;
    home?: string;
    spansMaxBytes: number;
    attributeDenylist: readonly string[];
  };
  logs: {
    projectDir: string;
    home?: string;
    maxBytes: number;
  };
}

export function resolveLocalSinkConfig(args: ResolveLocalSinkArgs): ResolvedLocalSink | null {
  if (!args.diagnosticsRecord) {
    return null;
  }

  if (
    args.knownProject !== true &&
    !existsSync(join(brainStateRoot(args.projectDir, args.home), OPENKNOWLEDGE_DIR))
  ) {
    return null;
  }

  const home = args.home === undefined ? {} : { home: args.home };
  return {
    telemetry: {
      projectDir: args.projectDir,
      ...home,
      spansMaxBytes: SPANS_MAX_BYTES,
      attributeDenylist: TELEMETRY_ATTRIBUTE_DENYLIST,
    },
    logs: {
      projectDir: args.projectDir,
      ...home,
      maxBytes: LOGS_MAX_BYTES,
    },
  };
}
