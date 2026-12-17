import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { SettingsLayer } from './settings-sections';

export function settingsSearchKey(layer: SettingsLayer, sectionId: string): string {
  return `${layer}:${sectionId}`;
}

export interface SettingsSearchTerm {
  readonly label: MessageDescriptor;
  readonly workspaceKind?: 'team' | 'personal';
}

export function settingsSearchTerms(
  key: string,
  workspaceKind: 'team' | 'personal' | undefined,
): readonly MessageDescriptor[] {
  return [
    ...(window.okDesktop?.config?.updateEligibility === 'self-managed'
      ? []
      : (VENDOR_UPDATE_SEARCH_TERMS[key] ?? [])),
    ...(SETTINGS_SEARCH_TERMS[key] ?? []),
    ...(KIND_SEARCH_TERMS[key] ?? [])
      .filter((term) => term.workspaceKind === workspaceKind)
      .map((term) => term.label),
  ];
}

const KIND_SEARCH_TERMS: Readonly<Record<string, readonly SettingsSearchTerm[]>> = {
  'workspace:members': [
    { label: msg`People in this workspace`, workspaceKind: 'team' },
    { label: msg`Role`, workspaceKind: 'team' },
  ],
  'project:people': [
    { label: msg`Workspace access`, workspaceKind: 'team' },
    { label: msg`Shared files`, workspaceKind: 'personal' },
  ],
};

const VENDOR_UPDATE_SEARCH_TERMS: Readonly<Record<string, readonly MessageDescriptor[]>> = {
  'device:about': [msg`Download and install updates automatically`],
};

const SETTINGS_SEARCH_TERMS: Readonly<Record<string, readonly MessageDescriptor[]>> = {
  'account:profile': [msg`Profile picture`, msg`Email`],
  'account:preferences': [
    msg`Theme`,
    msg`Language`,
    msg`Editor`,
    msg`Word wrap`,
    msg`Preview tabs`,
    msg`Follow the agent's edits`,
  ],
  'account:agent-connections': [msg`Connect an AI tool`, msg`MCP address`],
  'account:workspaces': [msg`Your workspaces`],
  'account:diagnostics': [msg`Record detailed diagnostics`, msg`Clear recording so far`],
  'device:background-process': [msg`Start at login`],
  'device:device-agent-connections': [msg`MCP and Skill`, msg`Terminal command`],
  'device:local-diagnostics': [msg`Record diagnostics on this computer`],
  'device:spelling': [msg`Check spelling while typing`, msg`Spelling languages`],
  'device:about': [msg`Updates`],
  'device:plugins': [msg`Slidev`],
  'workspace:general': [msg`Name`, msg`URL`],
  'project:general': [msg`Name`, msg`URL`, msg`MCP address`],
  'project:preferences': [msg`Attachments`, msg`Broken internal links`, msg`Content rules`],
  'project:storage': [msg`Brain capacity`, msg`Largest items`],
  'project:trash': [msg`Deleted items`],
  'project:published': [msg`Pages published from this brain`],
};
