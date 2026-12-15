import {
  findSetRetiredEnvVars,
  RETIRED_CONFIG_ENV_VARS,
  retiredEnvVarMessage,
} from '@inkeep/openknowledge-core';

export function writeRetiredEnvVarWarnings(
  env: Record<string, string | undefined>,
  stderr: { write(chunk: string): unknown },
): void {
  for (const rename of findSetRetiredEnvVars(env, RETIRED_CONFIG_ENV_VARS)) {
    stderr.write(`[config] ${retiredEnvVarMessage(rename)}\n`);
  }
}
