import { type HostNameRules, hostNameRulesOf } from '@inkeep/openknowledge-core/asset-naming';

export type { HostNameRules, WindowsNameHazard } from '@inkeep/openknowledge-core/asset-naming';
export {
  hostNameRulesOf,
  refusesHostName,
  windowsNameHazard,
} from '@inkeep/openknowledge-core/asset-naming';

export const HOST_NAME_RULES: HostNameRules = hostNameRulesOf(process.platform);
