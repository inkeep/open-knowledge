export interface RetiredEnvVarRename {
  readonly kind: 'renamed';
  readonly retired: string;
  readonly replacement: string;
}

export interface RetiredEnvVarRemoval {
  readonly kind: 'removed';
  readonly retired: string;
  readonly instead: string;
}

export type RetiredEnvVar = RetiredEnvVarRename | RetiredEnvVarRemoval;

function renamed(suffix: string): RetiredEnvVarRename {
  return { kind: 'renamed', retired: `OK_${suffix}`, replacement: `OPENKNOWLEDGE_${suffix}` };
}

function removed(retired: string, instead: string): RetiredEnvVarRemoval {
  return { kind: 'removed', retired, instead };
}

const BRAINS_START_ON_DEMAND = 'Brains start when a tool needs them.';

export const RETIRED_CONFIG_ENV_VARS: readonly RetiredEnvVar[] = [
  ...[
    'BRIDGE_TOLERANCE_TELEMETRY',
    'CHANNEL',
    'DESKTOP_TERMINAL',
    'HOSTED_AGENT',
    'LANG',
    'LOG_LEVEL',
    'RECLAIM_DISABLE',
    'SHOWALL_MAX_ENTRIES',
  ].map(renamed),
  removed('OK_MCP_AUTOSTART', BRAINS_START_ON_DEMAND),
  removed('OPENKNOWLEDGE_MCP_AUTOSTART', BRAINS_START_ON_DEMAND),
];

export const RETIRED_DESKTOP_ENV_VARS: readonly RetiredEnvVarRename[] = [
  'BRIDGE_TOLERANCE_TELEMETRY',
  'BUG_REPORT_INTAKE_URL',
  'CHANNEL',
  'FEEDBACK_INTAKE_ORIGIN',
  'LANG',
  'LOG_LEVEL',
  'RECLAIM_DISABLE',
  'SHOWALL_MAX_ENTRIES',
  'UPDATER_FEED_URL',
].map(renamed);

export function findSetRetiredEnvVars<T extends RetiredEnvVar>(
  env: Record<string, string | undefined>,
  retiredVars: readonly T[],
): T[] {
  return retiredVars.filter(({ retired }) => (env[retired] ?? '').trim() !== '');
}

export function retiredEnvVarMessage(retiredVar: RetiredEnvVar): string {
  return retiredVar.kind === 'renamed'
    ? `${retiredVar.retired} is no longer read. Set ${retiredVar.replacement} instead.`
    : `${retiredVar.retired} was removed and is no longer read. ${retiredVar.instead}`;
}
