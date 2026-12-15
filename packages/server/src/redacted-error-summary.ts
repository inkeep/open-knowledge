import {
  BridgeInvariantViolationError,
  BridgeMergeContentLossError,
  toBridgeInvariantLog,
} from '@inkeep/openknowledge-core';

export function redactedErrorSummary(err: unknown): unknown {
  const verbose = process.env.OK_TELEMETRY_VERBOSE === '1';
  if (err instanceof BridgeMergeContentLossError) return err.toLog({ verbose });
  if (err instanceof BridgeInvariantViolationError) {
    return toBridgeInvariantLog(err.violation, { verbose });
  }
  return err instanceof Error ? err.message : String(err);
}
