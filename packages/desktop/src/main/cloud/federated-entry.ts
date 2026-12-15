import { classifyExistingMcpEntry, EDITOR_TARGETS } from '@inkeep/openknowledge';
import {
  ALL_EDITOR_IDS,
  classifyMcpLauncherEntry,
  RETIRED_MCP_LAUNCHER_FAMILIES,
} from '@inkeep/openknowledge-core';

function launcherClassification(home: string) {
  let hasKeep = false;
  let hasRetired = false;
  for (const id of ALL_EDITOR_IDS) {
    const target = EDITOR_TARGETS[id];
    if (target.scope !== 'global') continue;
    try {
      const existing = classifyExistingMcpEntry(target, '', home);
      if (existing.kind !== 'present') continue;
      const launcher = classifyMcpLauncherEntry(existing.entry);
      if (launcher.kind === 'recognized') {
        if (launcher.disposition === 'keep') {
          hasKeep = true;
        } else if (RETIRED_MCP_LAUNCHER_FAMILIES.has(launcher.descriptor.family)) {
          hasRetired = true;
        }
        continue;
      }
      if (launcher.reason === 'unknown-revision') {
        const retiredCloud = classifyMcpLauncherEntry(existing.entry, undefined, '');
        if (
          retiredCloud.kind === 'recognized' &&
          RETIRED_MCP_LAUNCHER_FAMILIES.has(retiredCloud.descriptor.family) &&
          retiredCloud.descriptor.knowledge === 'known'
        ) {
          hasRetired = true;
        }
      }
    } catch {}
  }
  return { hasKeep, hasRetired };
}

export function federatedEntryInstalled(home: string): boolean {
  return launcherClassification(home).hasKeep;
}

export function isExternalAgentConnected(home: string, statusConfigured: boolean): boolean {
  const { hasKeep, hasRetired } = launcherClassification(home);
  if (hasKeep) return true;
  if (hasRetired) return false;
  return statusConfigured;
}
