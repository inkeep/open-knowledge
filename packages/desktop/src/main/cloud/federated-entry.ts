import { classifyExistingMcpEntry, isEntryUpToDate, userMcpTarget } from '@inkeep/openknowledge';
import {
  ALL_EDITOR_IDS,
  classifyMcpLauncherEntry,
  RETIRED_MCP_LAUNCHER_FAMILIES,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core';

export function federatedEntryInstalled(home: string): boolean {
  return ALL_EDITOR_IDS.some((id) => {
    const target = userMcpTarget(id);
    if (target.scope !== 'global') return false;
    const existing = classifyExistingMcpEntry(target, '', home);
    if (existing.kind !== 'present') return false;
    if (isEntryUpToDate(existing.entry)) return true;
    if (resolveDesktopProductName() === 'oss') return false;
    const launcher = classifyMcpLauncherEntry(existing.entry);
    return (
      launcher.kind === 'recognized' &&
      !RETIRED_MCP_LAUNCHER_FAMILIES.has(launcher.descriptor.family)
    );
  });
}
